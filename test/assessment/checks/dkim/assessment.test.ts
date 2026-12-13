import { describe, expect, it } from "vitest";

import { assessDkimSelectors } from "../../../../src/assessment/checks/dkim/assessment";
import observedSelectorCheck from "../../../../src/assessment/checks/dkim/observed";
import type { DnsResponse, Resolver } from "../../../../src/shared/resolver";
import type { DkimSelectorObservation } from "../../../../src/storage/dkim-selectors";

describe("DKIM selector assessment", () => {
  it("classifies an observed selector with no DNS record as missing", async () => {
    const resolver = resolverReturning(dnsResponse());

    await expect(assessDkimSelectors(observations(), resolver)).resolves.toEqual([
      expect.objectContaining({
        domain: "example.invalid",
        selector: "rotating-2026",
        sourceIps: ["192.0.2.10", "2001:db8::10"],
        firstSeen: 1_735_689_600,
        lastSeen: 1_767_225_600,
        dnsName: "rotating-2026._domainkey.example.invalid",
        posture: "missing",
      }),
    ]);
    expect(resolver.queries).toEqual(["rotating-2026._domainkey.example.invalid"]);
  });

  it("classifies an empty public-key value as revoked", async () => {
    const result = await assessDkimSelectors(
      observations(),
      resolverReturning(dnsResponse("v=DKIM1; p=")),
    );

    expect(result[0]).toMatchObject({
      posture: "revoked",
      record: { valid: true, revoked: true },
      key: { status: "revoked", keyType: "rsa", bits: null },
    });
    expect(result[0]?.detail).toContain("explicitly revoked");
  });

  it("flags a testing-mode key that verifiers cannot enforce", async () => {
    const result = await assessDkimSelectors(
      observations(),
      resolverReturning(
        dnsResponse("v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=; t=y"),
      ),
    );

    expect(result[0]).toMatchObject({
      posture: "testing",
      record: { tags: { t: ["y"] } },
      key: { status: "valid", keyType: "ed25519", bits: 256 },
    });
    expect(result[0]?.detail).toContain("unsigned mail");
  });

  it.each([
    [512, "critical", "below the 1024-bit protocol floor"],
    [1_024, "weak", "below the current 2048-bit operational minimum"],
    [2_048, "pass", "meets the current operational minimum"],
  ] as const)("grades a %i-bit RSA key as %s", async (bits, posture, detail) => {
    const result = await assessDkimSelectors(
      observations(),
      resolverReturning(dnsResponse(`v=DKIM1; p=${rsaKey(bits)}`)),
    );

    expect(result[0]).toMatchObject({
      posture,
      key: { status: "valid", keyType: "rsa", bits },
      stale: true,
    });
    expect(result[0]?.detail).toContain(detail);
    expect(result[0]?.detail).toContain("absent rotation policy");
    expect(result[0]?.remediation).toContain(
      "Keep the previous key published during an overlap window",
    );
  });

  it("passes a valid Ed25519 key", async () => {
    const result = await assessDkimSelectors(
      observations(),
      resolverReturning(
        dnsResponse("v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="),
      ),
    );

    expect(result[0]).toMatchObject({
      posture: "pass",
      key: { status: "valid", keyType: "ed25519", bits: 256 },
    });
  });
});

describe("report-observed DKIM selector check", () => {
  it("emits a failing critical finding for an observed selector missing from DNS", async () => {
    expect(observedSelectorCheck.check.severity).toBe("critical");

    const finding = await observedSelectorCheck.check.run({
      domain: "example.invalid",
      resolver: resolverReturning(dnsResponse()),
      dkimSelectorObservations: observations(),
    });

    expect(finding).toMatchObject({
      checkId: "dkim-observed-selector-records",
      status: "fail",
      expected: "Every report-observed selector publishes a valid, non-revoked DKIM key",
    });
    expect(finding.observed).toContain("rotating-2026: missing");
    expect(finding.detail).toContain("broken rotation");
  });

  it("emits a failing critical finding for an observed revoked selector", async () => {
    const finding = await observedSelectorCheck.check.run({
      domain: "example.invalid",
      resolver: resolverReturning(dnsResponse("v=DKIM1; p=")),
      dkimSelectorObservations: observations(),
    });

    expect(finding).toMatchObject({
      checkId: "dkim-observed-selector-records",
      status: "fail",
    });
    expect(finding.observed).toContain("rotating-2026: revoked");
    expect(finding.detail).toContain("explicitly revoked");
  });

  it("reports malformed stored observations as an error rather than a context skip", async () => {
    const finding = await observedSelectorCheck.check.run({
      domain: "example.invalid",
      resolver: resolverReturning(dnsResponse()),
      dkimSelectorObservations: [
        {
          domain: "example.invalid",
          selector: "broken-window",
          sourceIp: "192.0.2.10",
          firstSeen: 2,
          lastSeen: 1,
        },
      ],
    });

    expect(finding).toMatchObject({
      status: "error",
      observed: "Invalid selector observation input",
    });
  });

  it("scores an invalid DKIM selector record as fail rather than warn", async () => {
    const finding = await observedSelectorCheck.check.run({
      domain: "example.invalid",
      resolver: resolverReturning(dnsResponse("v=DKIM1; p=not!valid!base64")),
      dkimSelectorObservations: observations(),
    });

    expect(finding.status).toBe("fail");
    expect(finding.observed).toContain("rotating-2026: invalid");
  });

  it("excludes retired/revoked selectors with zero recent traffic outside the 30-day recency window", async () => {
    const nowMs = Date.parse("2026-08-26T00:00:00.000Z");
    const retiredLastSeen = Math.floor(nowMs / 1_000) - 45 * 24 * 60 * 60;
    const finding = await observedSelectorCheck.check.run({
      domain: "example.invalid",
      resolver: resolverReturning(dnsResponse("v=DKIM1; p=")),
      now: nowMs,
      dkimSelectorObservations: [
        {
          domain: "example.invalid",
          selector: "retired-2025",
          sourceIp: "192.0.2.10",
          firstSeen: retiredLastSeen - 86_400,
          lastSeen: retiredLastSeen,
        },
      ],
    });

    expect(finding.status).toBe("skipped");
    expect(finding.detail).toContain("recent");
  });
});

function observations(): DkimSelectorObservation[] {
  return [
    {
      domain: "example.invalid",
      selector: "rotating-2026",
      sourceIp: "192.0.2.10",
      firstSeen: 1_735_689_600,
      lastSeen: 1_767_225_600,
    },
    {
      domain: "example.invalid",
      selector: "rotating-2026",
      sourceIp: "2001:db8::10",
      firstSeen: 1_751_328_000,
      lastSeen: 1_767_225_600,
    },
  ];
}

function dnsResponse(...records: string[]): DnsResponse {
  return {
    transport: "json",
    resolver: "primary",
    message: {
      Status: 0,
      Answer: records.map((data) => ({
        name: "rotating-2026._domainkey.example.invalid.",
        type: 16,
        TTL: 300,
        data,
      })),
    },
  };
}

function resolverReturning(response: DnsResponse): Resolver & {
  readonly queries: string[];
} {
  return {
    queries: [],
    query(name): Promise<DnsResponse> {
      this.queries.push(name);
      return Promise.resolve(response);
    },
  };
}

function rsaKey(modulusBits: number): string {
  const modulus = new Uint8Array(modulusBits / 8);
  modulus.fill(0x5a);
  modulus[0] = 0x80;
  const rsaPublicKey = der(0x30, [
    der(0x02, [new Uint8Array([0]), modulus]),
    der(0x02, [new Uint8Array([0x01, 0x00, 0x01])]),
  ]);
  const rsaAlgorithm = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  const subjectPublicKeyInfo = der(0x30, [
    rsaAlgorithm,
    der(0x03, [new Uint8Array([0]), rsaPublicKey]),
  ]);
  let binary = "";
  for (const byte of subjectPublicKeyInfo) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function der(tag: number, parts: readonly Uint8Array[]): Uint8Array {
  const contentLength = parts.reduce((sum, part) => sum + part.length, 0);
  const length = derLength(contentLength);
  const encoded = new Uint8Array(1 + length.length + contentLength);
  encoded[0] = tag;
  encoded.set(length, 1);
  let offset = 1 + length.length;
  for (const part of parts) {
    encoded.set(part, offset);
    offset += part.length;
  }
  return encoded;
}

function derLength(length: number): Uint8Array {
  if (length < 128) return new Uint8Array([length]);
  const octets: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    octets.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return new Uint8Array([0x80 | octets.length, ...octets]);
}
