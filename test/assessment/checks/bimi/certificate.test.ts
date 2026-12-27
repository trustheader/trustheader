import { describe, expect, it, vi } from "vitest";

import certificatePlugin from "../../../../src/assessment/checks/bimi/certificate";
import { parseMarkCertificateChain } from "../../../../src/assessment/checks/bimi/certificate-parser";
import type { DnsResponse, Resolver } from "../../../../src/shared/resolver";

const REGISTERED_MARK_CERTIFICATE = `-----BEGIN CERTIFICATE-----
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

const PRIOR_USE_MARK_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIEKzCCAxOgAwIBAgIUTgwqj3nWWaPttLxNgc3AOQx02kQwDQYJKoZIhvcNAQEL
BQAwVzEWMBQGA1UEAwwNYnJhbmQuZXhhbXBsZTEdMBsGA1UECgwURXhhbXBsZSBP
cmdhbmlzYXRpb24xHjAcBgorBgEEAYOeXwENDA5QcmlvciBVc2UgTWFyazAeFw0y
NjA4MTgwMTAwNThaFw0zNjA4MTUwMTAwNThaMFcxFjAUBgNVBAMMDWJyYW5kLmV4
YW1wbGUxHTAbBgNVBAoMFEV4YW1wbGUgT3JnYW5pc2F0aW9uMR4wHAYKKwYBBAGD
nl8BDQwOUHJpb3IgVXNlIE1hcmswggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEK
AoIBAQC4G0LlY7IeZdray50FH5FXObvs5s2VULCvQ/cscUktgt4MmiAI/Fqi54Jd
EM13wu5IZUWLFXCQRjpY5/v0QMAcDo9fFSTaqwOeGnEK6wTu11KdaTrY9yp13ajV
R3CubTEYMWpe/Glq8XTOOSfcW4f5cozEgTiin5oo35k0BMEmZ7c4ZUO//11WKHp2
K65+1R6OaMLAXteivGkya4kAfsVWrNSp5rdfhH0ozGTWxX93G3SB6hgAYS6jaRBG
VZAWZF3sVQibWslLd+qXjuqdwvzNo1DFu4QTTdbgkcpASNJm7u0Rh52WqWNha9E4
gnALWThw2EqDBx6jz3JzqNbJsj/jAgMBAAGjge4wgeswDAYDVR0TAQH/BAIwADAO
BgNVHQ8BAf8EBAMCB4AwEwYDVR0lBAwwCgYIKwYBBQUHAx8wGAYDVR0RBBEwD4IN
YnJhbmQuZXhhbXBsZTAdBgNVHQ4EFgQUM1CC1hRLt3dX20b8WG8tTIZMXTowfQYI
KwYBBQUHAQwEcTBvom2gazBpMGcwZRYNaW1hZ2Uvc3ZnK3htbDAxMC8wCwYJYIZI
AWUDBAIBBCBAPzup5kIpUOL63eg8XIhGyg9dkWB1cMwxRBWNS/3EGjAhFh9odHRw
czovL2Fzc2V0cy5leGFtcGxlL2xvZ28uc3ZnMA0GCSqGSIb3DQEBCwUAA4IBAQA5
QW5uz4YYm5dPtCmM4qAQaw8fQfoPD1q2Yk/iMOn1zf95UX8CdJ2pN4/gNiEsyGNl
z+6HUkaaODZxXRHGZCYxXuctow5PH8opjqWu/vGgd9DO/eCw+hrBKaZPN6TfT1uy
/2eS3mRnUyRSU+FJTbkiebTDxQ410T7KuFApYC4+Uv/G/sHwR/DAnqMOrNqEF9+T
2nR6fIg6XxwQ5GJft4Zhcas7LCZblk0QyJ/ctBvSLvHBDSmxgb4asYE4BOfA8bxT
CJyJOShZDVpX0I46kK9svCijKa5GZM1amfMoHZgSwyw0mNuuQcck6Z04RAhtw8pI
sfNzvZ/GAvaZKiYQG6ge
-----END CERTIFICATE-----`;

const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Brand</title><rect width="100" height="100"/></svg>';
function logoResponse() {
  return new Response(svg, { headers: { "content-type": "image/svg+xml" } });
}
function txtResponse(record: string): DnsResponse {
  return {
    transport: "json",
    resolver: "primary",
    message: {
      Status: 0,
      Answer: [
        {
          name: "default._bimi.example.test.",
          type: 16,
          TTL: 300,
          data: record,
        },
      ],
    },
  };
}

function addressResponse(type: 1 | 28, ...addresses: string[]): DnsResponse {
  return {
    transport: "json",
    resolver: "primary",
    message: {
      Status: 0,
      Answer: addresses.map((data) => ({
        name: "assets.example.",
        type,
        TTL: 300,
        data,
      })),
    },
  };
}

function resolverFor(
  record: string,
  addresses: { readonly a?: readonly string[]; readonly aaaa?: readonly string[] } = {
    a: ["8.8.8.8"],
  },
): Resolver {
  return {
    query: (_name, type) => {
      if (type === "A") return Promise.resolve(addressResponse(1, ...(addresses.a ?? [])));
      if (type === "AAAA") return Promise.resolve(addressResponse(28, ...(addresses.aaaa ?? [])));
      return Promise.resolve(txtResponse(record));
    },
  };
}

describe("BIMI mark certificate check", () => {
  it("rejects an otherwise valid mark when the served SVG differs", async () => {
    const result = await certificatePlugin.check.run({
      domain: "brand.example",
      resolver: resolverFor(
        "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.example/mark.pem",
      ),
      fetcher: async (url: RequestInfo | URL) =>
        String(url).endsWith(".svg")
          ? new Response(svg.replace("Brand", "Changed"), {
              headers: { "content-type": "image/svg+xml" },
            })
          : new Response(REGISTERED_MARK_CERTIFICATE),
      now: Date.parse("2027-01-01"),
    });
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("Logotype");
  });
  it("rejects a mark issued for a different domain", async () => {
    expect(
      (
        await certificatePlugin.check.run({
          domain: "wrong.example",
          resolver: resolverFor(
            "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.example/mark.pem",
          ),
          fetcher: async () => new Response(REGISTERED_MARK_CERTIFICATE),
          now: Date.parse("2027-01-01"),
        })
      ).status,
    ).toBe("fail");
  });
  it.each([
    [
      "302",
      () =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://other.example.invalid/mark.pem" },
          }),
        ),
      "Certificate retrieval returned a non-success status.",
    ],
    [
      "TypeError",
      () => Promise.reject(new TypeError("request rejected")),
      "Certificate retrieval failed.",
    ],
    [
      "timeout",
      () => Promise.reject(new DOMException("Timed out", "TimeoutError")),
      "Certificate retrieval failed.",
    ],
    [
      "200",
      () => Promise.resolve(new Response(REGISTERED_MARK_CERTIFICATE)),
      "subject=CN=brand.example",
    ],
  ] as const)(
    "handles certificate %s with bounded asset fetches",
    async (_case, respond, observed) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(respond)
        .mockImplementation(async () => logoResponse());
      const result = await certificatePlugin.check.run({
        domain: "brand.example",
        resolver: resolverFor(
          "v=BIMI1; l=https://assets.example.invalid/logo.svg; a=https://assets.example.invalid/mark.pem",
        ),
        fetcher,
        now: Date.parse("2026-08-18T12:00:00Z"),
      });
      expect(result.status).toBe(_case === "200" ? "pass" : "fail");
      expect(result.observed).toContain(observed);
      expect(fetcher).toHaveBeenCalledTimes(_case === "200" ? 2 : 1);
      expect(fetcher).toHaveBeenCalledWith("https://assets.example.invalid/mark.pem", {
        redirect: "manual",
        signal: expect.any(AbortSignal),
      });
    },
  );
  it("flags a missing certificate where receiver display requires one", async () => {
    await expect(
      certificatePlugin.check.run({
        domain: "brand.example",
        resolver: resolverFor("v=BIMI1; l=https://assets.example/logo.svg; a="),
      }),
    ).resolves.toMatchObject({
      checkId: "bimi-certificate",
      status: "warn",
      observed: "No mark certificate is published",
    });
  });

  it("skips certificate assessment for an explicit no-logo declaration", async () => {
    await expect(
      certificatePlugin.check.run({
        domain: "brand.example",
        resolver: resolverFor("v=BIMI1; l=; a=;"),
      }),
    ).resolves.toMatchObject({
      status: "skipped",
      observed: "The BIMI assertion explicitly declines logo publication",
    });
  });

  it("parses certificate identity, type and validity without claiming chain trust", async () => {
    const timeoutSignal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutSignal);
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith(".svg")
        ? logoResponse()
        : new Response(REGISTERED_MARK_CERTIFICATE, {
            headers: { "content-type": "application/pem-certificate-chain" },
          }),
    );
    const finding = await certificatePlugin.check.run({
      domain: "brand.example",
      resolver: resolverFor(
        "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.example/mark.pem",
      ),
      fetcher,
      now: Date.parse("2026-08-18T12:00:00Z"),
    });

    expect(finding).toMatchObject({
      status: "pass",
      observed:
        "subject=CN=brand.example, O=Example Organisation, markType=Registered Mark; issuer=CN=brand.example, O=Example Organisation, markType=Registered Mark; notBefore=2026-08-18T00:53:15.000Z; notAfter=2036-08-15T00:53:15.000Z; type=VMC",
    });
    expect(finding.detail).toContain(
      "Certificate chain validation was not performed because this runtime has no configured receiver trust store.",
    );
    expect(finding.detail).toContain("VMC has the broadest certificate-profile support");
    expect(fetcher).toHaveBeenCalledWith("https://assets.example/mark.pem", {
      redirect: "manual",
      signal: timeoutSignal,
    });
    expect(timeout).toHaveBeenCalledWith(10_000);
    timeout.mockRestore();
  });

  it("rejects non-ASCII bytes before decoding a PEM response", async () => {
    const pem = new TextEncoder().encode(REGISTERED_MARK_CERTIFICATE);
    const body = new Uint8Array(pem.byteLength + 1);
    body[0] = 0x80;
    body.set(pem, 1);

    await expect(
      certificatePlugin.check.run({
        domain: "brand.example",
        resolver: resolverFor(
          "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.example/mark.pem",
        ),
        fetcher: () => Promise.resolve(new Response(body)),
      }),
    ).resolves.toMatchObject({
      status: "fail",
      observed: "Certificate chain is not ASCII PEM.",
    });
  });

  it.each([
    ["PrintableString", 0x13],
    ["IA5String", 0x16],
  ] as const)("rejects non-ASCII bytes in a %s certificate name", (_name, tag) => {
    expect(parseMarkCertificateChain(nonAsciiNameCertificate(tag))).toBeNull();
  });

  it("rejects a multi-block PEM chain when a non-leaf certificate block is malformed", () => {
    const badChain = `${PRIOR_USE_MARK_CERTIFICATE}\n-----BEGIN CERTIFICATE-----\nZm9v\n-----END CERTIFICATE-----`;
    expect(parseMarkCertificateChain(badChain)).toBeNull();
  });

  it("identifies a common mark certificate and states its narrower support", async () => {
    const finding = await certificatePlugin.check.run({
      domain: "brand.example",
      resolver: resolverFor(
        "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.example/mark.pem",
      ),
      fetcher: async (url: RequestInfo | URL) =>
        String(url).endsWith(".svg") ? logoResponse() : new Response(PRIOR_USE_MARK_CERTIFICATE),
      now: Date.parse("2026-08-18T12:00:00Z"),
    });

    expect(finding).toMatchObject({ status: "pass" });
    expect(finding.observed).toContain("markType=Prior Use Mark");
    expect(finding.observed).toContain("type=CMC");
    expect(finding.detail).toContain("CMC support is narrower and receiver-specific.");
  });

  it("warns inside the configured certificate expiry window", async () => {
    const finding = await certificatePlugin.check.run({
      domain: "brand.example",
      resolver: resolverFor(
        "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.example/mark.pem",
      ),
      fetcher: async (url: RequestInfo | URL) =>
        String(url).endsWith(".svg") ? logoResponse() : new Response(REGISTERED_MARK_CERTIFICATE),
      now: Date.parse("2036-08-10T00:53:15Z"),
    });

    expect(finding.status).toBe("warn");
    expect(finding.detail).toContain(
      "The certificate is within the configured expiry warning window.",
    );
  });

  it("fails an expired certificate", async () => {
    const finding = await certificatePlugin.check.run({
      domain: "brand.example",
      resolver: resolverFor(
        "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.example/mark.pem",
      ),
      fetcher: async (url: RequestInfo | URL) =>
        String(url).endsWith(".svg") ? logoResponse() : new Response(REGISTERED_MARK_CERTIFICATE),
      now: Date.parse("2036-08-16T00:53:15Z"),
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain("The certificate has expired.");
  });

  it.each([
    ["malformed PEM", "not a certificate", {}],
    [
      "a certificate wrapped in unrelated content",
      `<html>${REGISTERED_MARK_CERTIFICATE}</html>`,
      {},
    ],
    [
      "a duplicated certificate",
      `${REGISTERED_MARK_CERTIFICATE}\n${REGISTERED_MARK_CERTIFICATE}`,
      {},
    ],
    [
      "an oversized declared certificate chain",
      REGISTERED_MARK_CERTIFICATE,
      { "content-length": "262145" },
    ],
  ] as const)("rejects %s as hostile certificate input", async (_caseName, body, headers) => {
    const finding = await certificatePlugin.check.run({
      domain: "brand.example",
      resolver: resolverFor(
        "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.example/mark.pem",
      ),
      fetcher: () => Promise.resolve(new Response(body, { headers })),
    });

    expect(finding.status).toBe("fail");
    expect(finding.detail).toContain(
      "The remotely supplied certificate was treated as hostile input.",
    );
  });

  it.each([
    [
      "an IPv4 loopback evidence URL",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://127.0.0.1:8443/mark.pem",
    ],
    [
      "a link-local evidence URL",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://169.254.169.254/mark.pem",
    ],
    [
      "a non-443 evidence port",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.example:8443/mark.pem",
    ],
    [
      "a .internal evidence hostname",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.internal/mark.pem",
    ],
    [
      "a .local evidence hostname",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.local/mark.pem",
    ],
    [
      "a .localhost evidence hostname",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.localhost/mark.pem",
    ],
    [
      "a localhost evidence hostname",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://localhost/mark.pem",
    ],
    [
      "a single-label evidence hostname",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://intranet/mark.pem",
    ],
    [
      "an IPv6 loopback evidence URL",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://[::1]/mark.pem",
    ],
    [
      "an IPv4-mapped IPv6 evidence URL",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://[::ffff:127.0.0.1]/mark.pem",
    ],
    [
      "a non-HTTPS evidence scheme",
      "v=BIMI1; l=https://assets.example/logo.svg; a=http://assets.example/mark.pem",
    ],
    [
      "credentials in the evidence URL",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://user:pass@assets.example/mark.pem",
    ],
    [
      "empty userinfo in the evidence URL",
      "v=BIMI1; l=https://assets.example/logo.svg; a=https://@assets.example/mark.pem",
    ],
  ] as const)(
    "skips certificate fetch for %s without issuing a request",
    async (_label, record) => {
      const fetcher = vi.fn<typeof fetch>(() =>
        Promise.resolve(new Response(REGISTERED_MARK_CERTIFICATE)),
      );
      const finding = await certificatePlugin.check.run({
        domain: "brand.example",
        resolver: resolverFor(record),
        fetcher,
      });

      expect(finding.status).toBe("skipped");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("accepts a public HTTPS evidence URL with an explicit port 443", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith(".svg") ? logoResponse() : new Response(REGISTERED_MARK_CERTIFICATE),
    );
    const finding = await certificatePlugin.check.run({
      domain: "brand.example",
      resolver: resolverFor(
        "v=BIMI1; l=https://assets.example:443/logo.svg; a=https://assets.example:443/mark.pem",
      ),
      fetcher,
      now: Date.parse("2026-08-18T12:00:00Z"),
    });

    expect(finding.status).toBe("pass");
    expect(fetcher).toHaveBeenCalledWith("https://assets.example/mark.pem", {
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });
    expect(fetcher).toHaveBeenCalledWith("https://assets.example/logo.svg", {
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });
  });

  it.each([
    ["loopback IPv4", { a: ["127.0.0.1"] }],
    ["private IPv4", { a: ["172.16.0.1"] }],
    ["link-local IPv6", { aaaa: ["fe80::1"] }],
    ["RFC 9637 documentation IPv6", { aaaa: ["3fff::1"] }],
    ["no public addresses", {}],
  ] as const)(
    "refuses certificate fetch when the evidence host resolves to %s",
    async (_label, addresses) => {
      const fetcher = vi.fn<typeof fetch>(() =>
        Promise.resolve(new Response(REGISTERED_MARK_CERTIFICATE)),
      );
      const finding = await certificatePlugin.check.run({
        domain: "brand.example",
        resolver: resolverFor(
          "v=BIMI1; l=https://assets.example/logo.svg; a=https://assets.example/mark.pem",
          addresses,
        ),
        fetcher,
      });

      expect(finding.status).toBe("fail");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("rejects repeated unclosed PEM headers in linear time", () => {
    const repeatedHeaders = "-----BEGIN CERTIFICATE-----".repeat(6_000);
    const started = performance.now();
    const parsed = parseMarkCertificateChain(repeatedHeaders);
    const elapsedMs = performance.now() - started;

    expect(parsed).toBeNull();
    expect(elapsedMs).toBeLessThan(100);
  });
});

function nonAsciiNameCertificate(tag: number): string {
  const encoded = REGISTERED_MARK_CERTIFICATE.replace(
    /-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s/g,
    "",
  );
  const binary = atob(encoded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const name = new TextEncoder().encode("brand.example");
  const offset = bytes.findIndex(
    (_byte, index) =>
      bytes[index] === 0x0c &&
      bytes[index + 1] === name.byteLength &&
      name.every((byte, nameIndex) => bytes[index + 2 + nameIndex] === byte),
  );
  if (offset < 0) {
    throw new Error("Certificate fixture name was not found.");
  }
  bytes[offset] = tag;
  bytes[offset + 2] = 0x80;
  let mutated = "";
  for (const byte of bytes) {
    mutated += String.fromCharCode(byte);
  }
  const base64 = btoa(mutated)
    .match(/.{1,64}/g)
    ?.join("\n");
  if (base64 === undefined) {
    throw new Error("Certificate fixture could not be encoded.");
  }
  return `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----`;
}
