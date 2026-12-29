import { describe, expect, it } from "vitest";

import { fetchAndValidateLogo } from "../../../src/assessment/checks/bimi/media";
import {
  HOSTED_BIMI_LOGO_LIMIT_BYTES,
  type HostedBimiAssetRecord,
  type HostedBimiRepository,
  hostedBimiDnsRecord,
  serveHostedBimiAsset,
  storeHostedBimiAsset,
  validateHostedBimiUpload,
} from "../../../src/features/hosted-bimi";

const domain = "brand.example.invalid";
const validLogo =
  '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Brand</title><rect width="100" height="100"/></svg>';
const VALID_MARK_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIELTCCAxWgAwIBAgIUa9RuOgdpmMd2Ccs+LC2n4KlW+SowDQYJKoZIhvcNAQEL
BQAwWDEWMBQGA1UEAwwNYnJhbmQuZXhhbXBsZTEdMBsGA1UECgwURXhhbXBsZSBP
cmdhbmlzYXRpb24xHzAdBgorBgEEAYOeXwENDA9SZWdpc3RlcmVkIE1hcmswHhcN
MjYwODE4MDA1MzE1WhcNMzYwODE1MDA1MzE1WjBYMRYwFAYDVQQDDA1icmFuZC5l
eGFtcGxlMR0wGwYDVQQKDBRFeGFtcGxlIE9yZ2FuaXNhdGlvbjEfMB0GCisGAQQB
g55fAQ0MD1JlZ2lzdGVyZWQgTWFyazCCASIwDQYJKoZIhvcNAQEBBQADggEPADCC
AQoCggEBALb9H+sIz7cAgbKeaiPLraedCsOkXQd81VvWnA/UYA8cefxhkoSeQSb8
q2DUhqQplCisbn14AkbxMnvY/nTbvf0MuudUEUHmiDC8EUauTK5a6MLwEiCxxMva
jCNzQrGg59lBWerjdkW/RkyHImTDutdSAbyzWCLM4U+SMRrCAfFZMR1JyKtQaZiL
NffHPJIVcjt2pYcM9tzp0oAFl14F5YjlJgzCyi4y8fiRorDbPQB4LLQJjXCtlh1c
iPFBkCmRTkkPynMNuqkjC0s/cUHzwBbcl1rOic2GwsmaHdFIJc1jtzjN3rWkKqbC
2UFj2e91/YCrWaQkhnYV2Ez30qxVchECAwEAAaOB7jCB6zAMBgNVHRMBAf8EAjAA
MA4GA1UdDwEB/wQEAwIHgDATBgNVHSUEDDAKBggrBgEFBQcDHzAYBgNVHREEETAP
gg1icmFuZC5leGFtcGxlMB0GA1UdDgQWBBSlqqpJ13EqBmzEvtERphWqmm5NpzB9
BggrBgEFBQcBDARxMG+ibaBrMGkwZzBlFg1pbWFnZS9zdmcreG1sMDEwLzALBglg
hkgBZQMEAgEEIEA/O6nmQilQ4vrd6DxciEbKD12RYHVwzDFEFY1L/cQaMCEWH2h0
dHBzOi8vYXNzZXRzLmV4YW1wbGUvbG9nby5zdmcwDQYJKoZIhvcNAQELBQADggEB
AHld/QYqzEPE3wQh8W+cpcLdIDwBJWMtJmVxGZ7VqhRcuL2+4eKgmQJoCMjkq/Ko
5ejT9ccwEC/ADLSrq6mjQYL5b5DDLnPjAnkNGZDR6wtWsC6g6zcO+BFB1r8RVdHX
8CYQDpHuv7OIb619uXXbYdVFtrrSrrOmeWih6mvdITlxlUG0FiQpcUyt+f9H5Z4J
3yOrH7OlgXonNJFvvFKZz3q1n5j+d+hrEndzfT5tJLDw0DFJYy3baxtTnM7koPVM
ndfXwjXpv+d961qScvvr6Ajm3PYz0dxwiZ1X+28Y4j6rNRKj3YbwLyfyRqmkyqr3
ZGY26UDaFdSLvGEUZ0YNpl8=
-----END CERTIFICATE-----`;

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

  it("stores a structurally valid domain-matching certificate under the tenant-owned key", async () => {
    const bucket = memoryBucket();
    const repository = memoryRepository("brand.example");
    await storeHostedBimiAsset({
      tenantId: "tenant-a",
      domain: "brand.example",
      kind: "logo",
      request: upload(validLogo, "image/svg+xml"),
      assets: bucket,
      repository,
    });
    const result = await storeHostedBimiAsset({
      tenantId: "tenant-a",
      domain: "brand.example",
      kind: "certificate",
      request: upload(VALID_MARK_CERTIFICATE, "application/pem-certificate-chain"),
      assets: bucket,
      repository,
    });

    expect(result).toMatchObject({
      ok: true,
      record: { certificateExpiresAt: "2036-08-15T00:53:15.000Z" },
    });
    expect(repository.records.get("tenant-a\u0000brand.example")?.certificateSha256).toMatch(
      /^[a-f0-9]{64}$/u,
    );
    const changed = await storeHostedBimiAsset({
      tenantId: "tenant-a",
      domain: "brand.example",
      kind: "logo",
      request: upload(validLogo.replace("Brand", "Changed"), "image/svg+xml"),
      assets: bucket,
      repository,
    });
    expect(changed).toMatchObject({
      ok: true,
      record: { certificateKey: null, certificateExpiresAt: null },
    });
    expect(
      await storeHostedBimiAsset({
        tenantId: "tenant-a",
        domain: "brand.example",
        kind: "certificate",
        request: upload(VALID_MARK_CERTIFICATE, "application/pem-certificate-chain"),
        assets: bucket,
        repository,
      }),
    ).toMatchObject({ ok: false });
    expect([...bucket.objects.keys()]).toEqual([
      "hosted-bimi/tenant-a/brand.example/logo.svg",
      "hosted-bimi/tenant-a/brand.example/certificate.pem",
    ]);
    expect(result.ok && result.record.certificateSha256).toMatch(/^[a-f0-9]{64}$/u);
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
      `${VALID_MARK_CERTIFICATE}\n${certificateWithName("other.example")}`,
      "application/pem-certificate-chain",
      "linkage is broken",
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
      "v=BIMI1; l=https://public.example.invalid/bimi/brand.example.invalid/logo.svg; a=https://public.example.invalid/bimi/brand.example.invalid/certificate.pem",
    );
  });

  it("admits a currently valid leaf only when its DNS SAN exactly matches the domain", async () => {
    await expect(
      validateHostedBimiUpload(
        "certificate",
        upload(VALID_MARK_CERTIFICATE, "application/pem-certificate-chain"),
        { domain: "brand.example", now: Date.parse("2026-08-25T00:00:00.000Z") },
      ),
    ).resolves.toMatchObject({ ok: true, reason: null });

    await expect(
      validateHostedBimiUpload(
        "certificate",
        upload(VALID_MARK_CERTIFICATE, "application/pem-certificate-chain"),
        { domain: "other.example", now: Date.parse("2026-08-25T00:00:00.000Z") },
      ),
    ).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining("DNS SAN does not match"),
    });
  });

  it("rejects an expired mark certificate before storage", async () => {
    await expect(
      validateHostedBimiUpload(
        "certificate",
        upload(VALID_MARK_CERTIFICATE, "application/pem-certificate-chain"),
        { domain: "brand.example", now: Date.parse("2036-08-16T00:53:15.000Z") },
      ),
    ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("expired") });
  });

  it("serves only a complete, unambiguous active tenant asset pair from the public path", async () => {
    const bucket = memoryBucket();
    const repository = memoryRepository();
    const record = repository.records.get("tenant-a\u0000brand.example.invalid");
    if (record === undefined) throw new Error("test setup failed");
    repository.records.set("tenant-a\u0000brand.example.invalid", {
      ...record,
      logoKey: "hosted-bimi/tenant-a/brand.example.invalid/logo.svg",
      certificateKey: "hosted-bimi/tenant-a/brand.example.invalid/certificate.pem",
    });
    bucket.objects.set(
      "hosted-bimi/tenant-a/brand.example.invalid/logo.svg",
      new TextEncoder().encode(validLogo),
    );
    bucket.objects.set(
      "hosted-bimi/tenant-a/brand.example.invalid/certificate.pem",
      new TextEncoder().encode(VALID_MARK_CERTIFICATE),
    );

    const response = await serveHostedBimiAsset({
      request: new Request("https://public.example.invalid/bimi/brand.example.invalid/logo.svg"),
      assets: bucket,
      repository,
    });

    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe("image/svg+xml");
    expect(response?.headers.get("content-security-policy")).toBe(
      "default-src 'none'; base-uri 'none'; form-action 'none'; sandbox",
    );
    await expect(response?.text()).resolves.toBe(validLogo);

    const certificateResponse = await serveHostedBimiAsset({
      request: new Request(
        "https://public.example.invalid/bimi/brand.example.invalid/certificate.pem",
      ),
      assets: bucket,
      repository,
    });
    expect(certificateResponse?.status).toBe(200);
    expect(certificateResponse?.headers.get("content-type")).toBe(
      "application/pem-certificate-chain",
    );
    await expect(certificateResponse?.text()).resolves.toBe(VALID_MARK_CERTIFICATE);

    await expect(
      serveHostedBimiAsset({
        request: new Request("https://public.example.invalid/bimi/brand.example.invalid/mark.pem"),
        assets: bucket,
        repository,
      }),
    ).resolves.toBeNull();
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

  it("supports self-asserted BIMI with logo only and a=;", async () => {
    expect(
      hostedBimiDnsRecord("https://public.example.invalid", domain, { includeCertificate: false }),
    ).toBe("v=BIMI1; l=https://public.example.invalid/bimi/brand.example.invalid/logo.svg; a=");

    const bucket = memoryBucket();
    const repository = memoryRepository();
    const record = repository.records.get("tenant-a\u0000brand.example.invalid");
    if (record === undefined) throw new Error("test setup failed");
    repository.records.set("tenant-a\u0000brand.example.invalid", {
      ...record,
      logoKey: "hosted-bimi/tenant-a/brand.example.invalid/logo.svg",
      certificateKey: null,
    });
    bucket.objects.set(
      "hosted-bimi/tenant-a/brand.example.invalid/logo.svg",
      new TextEncoder().encode(validLogo),
    );

    const logoResponse = await serveHostedBimiAsset({
      request: new Request("https://public.example.invalid/bimi/brand.example.invalid/logo.svg"),
      assets: bucket,
      repository,
    });
    expect(logoResponse?.status).toBe(200);
    await expect(logoResponse?.text()).resolves.toBe(validLogo);

    const certResponse = await serveHostedBimiAsset({
      request: new Request(
        "https://public.example.invalid/bimi/brand.example.invalid/certificate.pem",
      ),
      assets: bucket,
      repository,
    });
    expect(certResponse?.status).toBe(404);
  });

  const svgStart =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.2" baseProfile="tiny-ps"';
  const shape = '<defs><rect id="mark" width="10" height="10"/></defs>';

  it.each([
    ["local href", `${svgStart}><title>Brand</title>${shape}<use href="#mark"/></svg>`, null],
    [
      "local xlink:href",
      `${svgStart}><title>Brand</title>${shape}<use xlink:href="#mark"/></svg>`,
      null,
    ],
    [
      "external href",
      `${svgStart}><title>Brand</title><use href="https://assets.example.invalid/x.svg#a"/></svg>`,
      "resources are not permitted",
    ],
    [
      "relative xlink:href",
      `${svgStart}><title>Brand</title><use xlink:href="x.svg#a"/></svg>`,
      "resources are not permitted",
    ],
    [
      "disabled focus and zoom",
      `${svgStart} zoomAndPan="disable"><title>Brand</title><g focusable="false"/></svg>`,
      null,
    ],
    [
      "enabled focus",
      `${svgStart}><title>Brand</title><g focusable="true"/></svg>`,
      "focusable may only be false",
    ],
    [
      "enabled zoom",
      `${svgStart} zoomAndPan="magnify"><title>Brand</title></svg>`,
      "zoomAndPan may only be disable",
    ],
    ["multiple roots", validLogo + validLogo, "exactly one root element"],
  ] as const)("keeps SVG upload and assessment in parity for %s", async (_case, svg, issue) => {
    const contentType = "image/svg+xml";
    const admitted = await validateHostedBimiUpload("logo", upload(svg, contentType));
    const assessed = await fetchAndValidateLogo(
      new URL("https://assets.example.invalid/logo.svg"),
      () => Promise.resolve(new Response(svg, { headers: { "content-type": contentType } })),
    );

    expect(admitted.ok, "upload admission").toBe(issue === null);
    expect(assessed.ok, "assessment").toBe(issue === null);
    const expectedIssue = issue === null ? null : expect.stringContaining(issue);
    expect(admitted.reason).toEqual(expectedIssue);
    expect(assessed.issue).toEqual(expectedIssue);
  });

  it.each([
    [
      "a style attribute with CSS hex escapes",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Brand</title><rect width="10" height="10" style="fill: \\000075rl(https://assets.example.invalid/x.png)"/></svg>',
    ],
    [
      "a style attribute with image-set",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Brand</title><rect width="10" height="10" style=\'background-image: image-set("https://assets.example.invalid/x.png" 1x)\'/></svg>',
    ],
    [
      "an inline style attribute",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Brand</title><rect width="10" height="10" style="fill: #000"/></svg>',
    ],
    [
      "a protocol-relative xml:base attribute",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" xml:base="//assets.example.invalid/"><title>Brand</title><rect width="10" height="10"/></svg>',
    ],
    [
      "an escaped url function in a presentation attribute",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Brand</title><rect width="10" height="10" fill="\\000075rl(https://assets.example.invalid/x.svg#g)"/></svg>',
    ],
    [
      "a protocol-relative url function in a presentation attribute",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Brand</title><rect width="10" height="10" fill="url(//assets.example.invalid/x.svg#g)"/></svg>',
    ],
  ] as const)("rejects SVG Tiny P/S uploads containing %s", async (_label, svg) => {
    await expect(
      validateHostedBimiUpload("logo", upload(svg, "image/svg+xml")),
    ).resolves.toMatchObject({ ok: false });
  });

  it("checks the issuer validity window even when the leaf is current", async () => {
    const mark = {
      cn: "brand.example",
      markType: "Registered Mark",
      sans: ["brand.example"],
      includeBimiEku: true,
    };
    const chain =
      buildSyntheticCert(mark) + "\n" + buildSyntheticCert({ ...mark, expires: "270101000000Z" });
    const check = (now: string) =>
      validateHostedBimiUpload("certificate", upload(chain, "application/pem-certificate-chain"), {
        domain: "brand.example",
        now: Date.parse(now),
      });
    await expect(check("2026-12-31")).resolves.toMatchObject({ ok: true });
    await expect(check("2027-01-01")).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining("expired"),
    });
  });
  it("accepts a wildcard dNSName SAN alongside the apex domain and rejects ordinary non-BIMI TLS certs", async () => {
    const wildcardCert = buildSyntheticCert({
      cn: "brand.example",
      markType: "Registered Mark",
      sans: ["brand.example", "*.brand.example"],
      includeBimiEku: true,
    });
    await expect(
      validateHostedBimiUpload(
        "certificate",
        upload(wildcardCert, "application/pem-certificate-chain"),
        {
          domain: "brand.example",
          now: Date.parse("2026-08-25T00:00:00.000Z"),
        },
      ),
    ).resolves.toMatchObject({ ok: true });

    for (const [domain, ok] of [
      ["mail.brand.example", true],
      ["a.mail.brand.example", false],
    ] as const) {
      await expect(
        validateHostedBimiUpload(
          "certificate",
          upload(wildcardCert, "application/pem-certificate-chain"),
          { domain, now: Date.parse("2027-01-01") },
        ),
      ).resolves.toMatchObject({ ok });
    }
    const ordinaryTlsCert = buildSyntheticCert({
      cn: "brand.example",
      markType: null,
      sans: ["brand.example"],
      includeBimiEku: false,
    });
    await expect(
      validateHostedBimiUpload(
        "certificate",
        upload(ordinaryTlsCert, "application/pem-certificate-chain"),
        { domain: "brand.example", now: Date.parse("2026-08-25T00:00:00.000Z") },
      ),
    ).resolves.toMatchObject({ ok: false });

    const missingEkuCert = buildSyntheticCert({
      cn: "brand.example",
      markType: "Registered Mark",
      sans: ["brand.example"],
      includeBimiEku: false,
    });
    await expect(
      validateHostedBimiUpload(
        "certificate",
        upload(missingEkuCert, "application/pem-certificate-chain"),
        { domain: "brand.example", now: Date.parse("2026-08-25T00:00:00.000Z") },
      ),
    ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("1.3.6.1.5.5.7.3.31") });
  });
});

function buildSyntheticCert(input: {
  cn: string;
  markType: string | null;
  sans: readonly string[];
  includeBimiEku: boolean;
  expires?: string;
}): string {
  const derLen = (length: number): number[] =>
    length < 0x80
      ? [length]
      : length < 0x100
        ? [0x81, length]
        : [0x82, (length >> 8) & 0xff, length & 0xff];
  const tlv = (tag: number, content: Uint8Array | number[]): Uint8Array => {
    const body = content instanceof Uint8Array ? content : Uint8Array.from(content);
    const len = derLen(body.length);
    const out = new Uint8Array(1 + len.length + body.length);
    out[0] = tag;
    out.set(len, 1);
    out.set(body, 1 + len.length);
    return out;
  };
  const concat = (...parts: Uint8Array[]): Uint8Array => {
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  };
  const ascii = (s: string) => new TextEncoder().encode(s);
  const rdn = (oid: number[], value: string) =>
    tlv(0x31, tlv(0x30, concat(tlv(0x06, oid), tlv(0x0c, ascii(value)))));
  const nameParts = [rdn([0x55, 0x04, 0x03], input.cn)];
  if (input.markType !== null) {
    // OID 1.3.6.1.4.1.53087.1.13
    nameParts.push(
      rdn([0x2b, 0x06, 0x01, 0x04, 0x01, 0x83, 0x9e, 0x5f, 0x01, 0x0d], input.markType),
    );
  }
  const name = tlv(0x30, concat(...nameParts));
  const validity = tlv(
    0x30,
    concat(tlv(0x17, ascii("260101000000Z")), tlv(0x17, ascii(input.expires ?? "360101000000Z"))),
  );
  const extensions: Uint8Array[] = [
    Uint8Array.from(
      atob(
        "MH0GCCsGAQUFBwEMBHEwb6JtoGswaTBnMGUWDWltYWdlL3N2Zyt4bWwwMTAvMAsGCWCGSAFlAwQCAQQgQD87qeZCKVDi+t3oPFyIRsoPXZFgdXDMMUQVjUv9xBowIRYfaHR0cHM6Ly9hc3NldHMuZXhhbXBsZS9sb2dvLnN2Zw==",
      ),
      (c) => c.charCodeAt(0),
    ),
  ];
  const sanValues = tlv(0x30, concat(...input.sans.map((san) => tlv(0x82, ascii(san)))));
  extensions.push(tlv(0x30, concat(tlv(0x06, [0x55, 0x1d, 0x11]), tlv(0x04, sanValues))));
  if (input.includeBimiEku) {
    // EKU OID 2.5.29.37 -> SEQUENCE { OID 1.3.6.1.5.5.7.3.31 }
    const ekuSeq = tlv(0x30, tlv(0x06, [0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x1f]));
    extensions.push(tlv(0x30, concat(tlv(0x06, [0x55, 0x1d, 0x25]), tlv(0x04, ekuSeq))));
  }
  const tbs = tlv(
    0x30,
    concat(
      tlv(0xa0, tlv(0x02, [2])), // v3
      tlv(0x02, [1]), // serial
      tlv(0x30, tlv(0x06, [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])), // sigAlg
      name, // issuer
      validity,
      name, // subject
      tlv(0x30, concat(tlv(0x30, tlv(0x06, [0x2a])), tlv(0x03, [0, 1]))), // spki
      tlv(0xa3, tlv(0x30, concat(...extensions))),
    ),
  );
  const cert = tlv(0x30, concat(tbs, tlv(0x30, tlv(0x06, [0x2a])), tlv(0x03, [0, 1])));
  const base64 = btoa(String.fromCharCode(...cert));
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/gu)?.join("\n")}\n-----END CERTIFICATE-----`;
}

function upload(body: string, contentType: string): Request {
  return new Request("https://app.example.invalid/upload", {
    method: "PUT",
    headers: { "content-type": contentType },
    body,
  });
}

function certificateWithName(name: string): string {
  if (name.length !== "brand.example".length) throw new Error("replacement name length changed");
  const encoded = VALID_MARK_CERTIFICATE.replace(
    /-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s/gu,
    "",
  );
  const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  const before = new TextEncoder().encode("brand.example");
  const after = new TextEncoder().encode(name);
  let replacements = 0;
  for (let offset = 0; offset <= bytes.length - before.length; offset += 1) {
    if (!before.every((byte, index) => bytes[offset + index] === byte)) continue;
    bytes.set(after, offset);
    replacements += 1;
  }
  if (replacements < 2) throw new Error("certificate fixture names were not found");
  const base64 = btoa(String.fromCharCode(...bytes));
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/gu)?.join("\n")}\n-----END CERTIFICATE-----`;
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

function memoryRepository(repositoryDomain = domain): HostedBimiRepository & {
  records: Map<string, HostedBimiAssetRecord>;
} {
  const records = new Map<string, HostedBimiAssetRecord>();
  const key = (tenantId: string, value: string) => `${tenantId}\u0000${value}`;
  records.set(key("tenant-a", repositoryDomain), {
    tenantId: "tenant-a",
    domain: repositoryDomain,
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
