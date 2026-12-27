import { describe, expect, it, vi } from "vitest";

import recordPlugin from "../../../../src/assessment/checks/bimi/record";
import { scoreFindings } from "../../../../src/assessment/scoring";
import type { DnsResponse, Resolver } from "../../../../src/shared/resolver";

function txtResponse(...records: string[]): DnsResponse {
  return {
    transport: "json",
    resolver: "primary",
    message: {
      Status: 0,
      Answer: records.map((data) => ({
        name: "example.test.",
        type: 16,
        TTL: 300,
        data,
      })),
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

function bimiResolver(
  record = "v=BIMI1; l=https://assets.example/logo.svg; a=",
  addresses: { readonly a?: readonly string[]; readonly aaaa?: readonly string[] } = {
    a: ["8.8.8.8"],
  },
): Resolver {
  return {
    query: (name, type) => {
      if (type === "A") return Promise.resolve(addressResponse(1, ...(addresses.a ?? [])));
      if (type === "AAAA") return Promise.resolve(addressResponse(28, ...(addresses.aaaa ?? [])));
      return Promise.resolve(
        txtResponse(name.startsWith("_dmarc.") ? "v=DMARC1; p=reject" : record),
      );
    },
  };
}

describe("BIMI record and logo check", () => {
  it("reports an absent optional BIMI assertion as informational without grading DMARC", async () => {
    const query = vi.fn<Resolver["query"]>((name) =>
      Promise.resolve(name.startsWith("_dmarc.") ? txtResponse("v=DMARC1; p=none") : txtResponse()),
    );
    const fetcher = vi.fn<typeof fetch>();

    const finding = await recordPlugin.check.run({
      domain: "example.test",
      resolver: { query },
      fetcher,
    });

    expect(finding).toMatchObject({
      checkId: "bimi-record-logo",
      status: "info",
      observed: "No BIMI assertion at the default selector",
    });
    expect(scoreFindings([{ finding, severity: recordPlugin.check.severity }])).toMatchObject({
      score: 100,
      earnedWeight: 5,
      availableWeight: 5,
    });
    expect(query).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith("default._bimi.example.test", "TXT");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not treat an unrelated TXT record as a malformed BIMI assertion", async () => {
    const query = vi.fn<Resolver["query"]>((name) =>
      Promise.resolve(
        name.startsWith("_dmarc.")
          ? txtResponse("v=DMARC1; p=none")
          : txtResponse("site-verification=unrelated"),
      ),
    );

    await expect(
      recordPlugin.check.run({ domain: "example.test", resolver: { query } }),
    ).resolves.toMatchObject({
      status: "info",
      observed: "No BIMI assertion at the default selector",
    });
    expect(query).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith("default._bimi.example.test", "TXT");
  });

  it("fails a published BIMI assertion whose DMARC enforcement prerequisite is unmet", async () => {
    const query = vi.fn<Resolver["query"]>((name) =>
      Promise.resolve(
        txtResponse(
          name.startsWith("_dmarc.")
            ? "v=DMARC1; p=none"
            : "v=BIMI1; l=https://assets.example/logo.svg; a=",
        ),
      ),
    );
    const fetcher = vi.fn<typeof fetch>();

    await expect(
      recordPlugin.check.run({
        domain: "example.test",
        resolver: { query },
        fetcher,
      }),
    ).resolves.toMatchObject({
      checkId: "bimi-record-logo",
      status: "fail",
      observed: "DMARC policy p=none; pct=100",
    });
    expect(query).toHaveBeenNthCalledWith(1, "default._bimi.example.test", "TXT");
    expect(query).toHaveBeenNthCalledWith(2, "_dmarc.example.test", "TXT");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("accepts the declarative no-logo state without fetching media", async () => {
    const query = vi.fn<Resolver["query"]>((name) =>
      Promise.resolve(
        txtResponse(name.startsWith("_dmarc.") ? "v=DMARC1; p=reject" : "v=BIMI1; l=; a=;"),
      ),
    );
    const fetcher = vi.fn<typeof fetch>();

    await expect(
      recordPlugin.check.run({
        domain: "example.test",
        resolver: { query },
        fetcher,
      }),
    ).resolves.toMatchObject({
      status: "pass",
      observed: "Valid explicit no-logo declaration at the default selector",
    });
    expect(query).toHaveBeenNthCalledWith(1, "default._bimi.example.test", "TXT");
    expect(query).toHaveBeenNthCalledWith(2, "_dmarc.example.test", "TXT");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not turn a literal backslash escape in TXT into a valid BIMI version", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const query = vi.fn<Resolver["query"]>((name) =>
      Promise.resolve(
        txtResponse(name.startsWith("_dmarc.") ? "v=DMARC1; p=reject" : "\\118=BIMI1; l=; a="),
      ),
    );

    await expect(
      recordPlugin.check.run({
        domain: "example.test",
        resolver: { query },
        fetcher,
      }),
    ).resolves.toMatchObject({
      status: "info",
      observed: "No BIMI assertion at the default selector",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not treat an omitted evidence tag as an explicit no-logo declaration", async () => {
    const fetcher = vi.fn<typeof fetch>();

    await expect(
      recordPlugin.check.run({
        domain: "example.test",
        resolver: {
          query: (name: string) =>
            Promise.resolve(
              txtResponse(name.startsWith("_dmarc.") ? "v=DMARC1; p=reject" : "v=BIMI1; l="),
            ),
        },
        fetcher,
      }),
    ).resolves.toMatchObject({
      status: "info",
      observed: "Valid BIMI assertion without a logo location",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty tag", "v=DMARC1;; p=reject"],
    ["current-generation test mode", "v=DMARC1; p=reject; t=y"],
  ] as const)("uses the shared DMARC assessment and rejects %s", async (_caseName, dmarcRecord) => {
    const query = vi.fn<Resolver["query"]>((name) =>
      Promise.resolve(
        txtResponse(
          name.startsWith("_dmarc.")
            ? dmarcRecord
            : "v=BIMI1; l=https://assets.example/logo.svg; a=",
        ),
      ),
    );
    const fetcher = vi.fn<typeof fetch>();

    await expect(
      recordPlugin.check.run({
        domain: "example.test",
        resolver: { query },
        fetcher,
      }),
    ).resolves.toMatchObject({ status: "fail" });
    expect(query).toHaveBeenNthCalledWith(1, "default._bimi.example.test", "TXT");
    expect(query).toHaveBeenNthCalledWith(2, "_dmarc.example.test", "TXT");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["a lowercase version", "v=bimi1; l=https://assets.example/logo.svg"],
    ["a missing location tag", "v=BIMI1; a=https://assets.example/mark.pem"],
    [
      "a duplicate location tag",
      "v=BIMI1; l=https://assets.example/one.svg; l=https://assets.example/two.svg",
    ],
    ["an insecure logo URL", "v=BIMI1; l=http://assets.example/logo.svg"],
    ["an unregistered logo format", "v=BIMI1; l=https://assets.example/logo.png"],
    ["an IPv4 loopback logo URL", "v=BIMI1; l=https://127.0.0.1/logo.svg"],
    ["an IPv4 link-local logo URL", "v=BIMI1; l=https://169.254.169.254/logo.svg"],
    ["an IPv4 private logo URL", "v=BIMI1; l=https://172.16.0.1/logo.svg"],
    ["an integer-encoded IPv4 logo URL", "v=BIMI1; l=https://2130706433/logo.svg"],
    ["a hex-encoded IPv4 logo URL", "v=BIMI1; l=https://0x7f.0.0.1/logo.svg"],
    ["an IPv6 loopback logo URL", "v=BIMI1; l=https://[::1]/logo.svg"],
    ["an IPv4-mapped IPv6 logo URL", "v=BIMI1; l=https://[::ffff:127.0.0.1]/logo.svg"],
    ["a non-443 logo port", "v=BIMI1; l=https://assets.example:8443/logo.svg"],
    ["a .local logo hostname", "v=BIMI1; l=https://assets.local/logo.svg"],
    ["a .internal logo hostname", "v=BIMI1; l=https://assets.internal/logo.svg"],
    ["a .localhost logo hostname", "v=BIMI1; l=https://assets.localhost/logo.svg"],
    ["a localhost logo hostname", "v=BIMI1; l=https://localhost/logo.svg"],
    ["a single-label logo hostname", "v=BIMI1; l=https://intranet/logo.svg"],
    ["credentials in the logo URL", "v=BIMI1; l=https://user:pass@assets.example/logo.svg"],
    ["empty userinfo in the logo URL", "v=BIMI1; l=https://@assets.example/logo.svg"],
  ] as const)("rejects %s in the assertion syntax", async (_caseName, record) => {
    const fetcher = vi.fn<typeof fetch>();
    const finding = await recordPlugin.check.run({
      domain: "example.test",
      resolver: {
        query: (name: string) =>
          Promise.resolve(txtResponse(name.startsWith("_dmarc.") ? "v=DMARC1; p=reject" : record)),
      },
      fetcher,
    });

    expect(finding).toMatchObject({
      status: "fail",
      observed: "No single valid BIMI assertion at the default selector",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("fails a published BIMI assertion whose logo is unretrievable", async () => {
    const finding = await recordPlugin.check.run({
      domain: "example.test",
      resolver: bimiResolver(),
      fetcher: () => Promise.reject(new Error("network unavailable")),
    });

    expect(finding).toMatchObject({
      status: "fail",
      observed: "Logo retrieval failed.",
    });
  });

  it("fetches and validates a Tiny Portable/Secure logo", async () => {
    const logo = [
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps">',
      "<title>Example mark</title>",
      '<rect width="10" height="10" fill="#000"/>',
      '<circle cx="5" cy="5" r="2" fill="#fff"/>',
      "</svg>",
    ].join("");
    const query = vi.fn<Resolver["query"]>((name, type) => {
      if (type === "A") return Promise.resolve(addressResponse(1, "8.8.8.8"));
      if (type === "AAAA") return Promise.resolve(addressResponse(28));
      return Promise.resolve(
        txtResponse(
          name.startsWith("_dmarc.")
            ? "v=DMARC1; p=quarantine; pct=100"
            : "v=BIMI1; l=https://assets.example/logo.svg; a=",
        ),
      );
    });
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(logo, {
          headers: { "content-type": "image/svg+xml; charset=utf-8" },
        }),
      ),
    );

    const timeoutSignal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutSignal);
    const finding = await recordPlugin.check.run({
      domain: "example.test",
      resolver: { query },
      fetcher,
    });

    expect(finding).toMatchObject({
      status: "pass",
      observed: "Valid BIMI assertion and bounded SVG logo",
    });
    expect(finding.detail).toContain("full Relax NG schema validation was not performed");
    expect(finding.detail).toContain(
      "Apple Mail, Fastmail, Gmail, Yahoo and Zoho Mail are listed as supporting BIMI",
    );
    expect(finding.detail).toContain("Microsoft is listed as not supporting BIMI");
    expect(finding.detail).toContain(
      "a valid assertion never guarantees that a logo will be shown",
    );
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith("https://assets.example/logo.svg", {
      redirect: "manual",
      signal: timeoutSignal,
    });
    expect(timeout).toHaveBeenCalledWith(10_000);
    timeout.mockRestore();
  });

  it("accepts a public HTTPS logo URL with an explicit port 443", async () => {
    const logo =
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Example mark</title><rect width="10" height="10"/></svg>';
    const fetcher = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(logo, { headers: { "content-type": "image/svg+xml" } })),
    );

    const finding = await recordPlugin.check.run({
      domain: "example.test",
      resolver: bimiResolver("v=BIMI1; l=https://assets.example:443/logo.svg; a="),
      fetcher,
    });

    expect(finding).toMatchObject({
      status: "pass",
      observed: "Valid BIMI assertion and bounded SVG logo",
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith("https://assets.example/logo.svg", {
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });
  });

  it("validates a bounded gzip-compressed SVGZ logo", async () => {
    const logo =
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Example mark</title><rect fill="#000"/><circle fill="#fff"/></svg>';
    const compressed = await new Response(
      new Blob([logo]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer();
    const query = vi.fn<Resolver["query"]>((name, type) => {
      if (type === "A") return Promise.resolve(addressResponse(1, "8.8.8.8"));
      if (type === "AAAA") return Promise.resolve(addressResponse(28));
      return Promise.resolve(
        txtResponse(
          name.startsWith("_dmarc.")
            ? "v=DMARC1; p=reject"
            : "v=BIMI1; l=https://assets.example/logo.svgz; a=",
        ),
      );
    });

    const finding = await recordPlugin.check.run({
      domain: "example.test",
      resolver: { query },
      fetcher: () =>
        Promise.resolve(
          new Response(compressed, {
            headers: { "content-type": "image/svg+xml" },
          }),
        ),
    });

    expect(finding).toMatchObject({
      status: "pass",
      observed: "Valid BIMI assertion and bounded SVG logo",
    });
  });

  it("rejects an SVGZ expansion beyond the uncompressed ceiling", async () => {
    const oversizedLogo =
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Mark</title><desc>' +
      "x".repeat(40_000) +
      "</desc></svg>";
    const compressed = await new Response(
      new Blob([oversizedLogo]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer();

    const finding = await recordPlugin.check.run({
      domain: "example.test",
      resolver: {
        query: (name: string, type: string) => {
          if (type === "A") return Promise.resolve(addressResponse(1, "8.8.8.8"));
          if (type === "AAAA") return Promise.resolve(addressResponse(28));
          return Promise.resolve(
            txtResponse(
              name.startsWith("_dmarc.")
                ? "v=DMARC1; p=reject"
                : "v=BIMI1; l=https://assets.example/logo.svgz; a=",
            ),
          );
        },
      },
      fetcher: () =>
        Promise.resolve(
          new Response(compressed, {
            headers: { "content-type": "image/svg+xml" },
          }),
        ),
    });

    expect(finding).toMatchObject({
      status: "fail",
      observed: "Logo exceeds the 32 KiB uncompressed limit.",
    });
  });

  it.each([
    [
      "an entity declaration",
      '<!DOCTYPE svg [<!ENTITY x "x">]><svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>&x;</title></svg>',
      "image/svg+xml",
      {},
      "DOCTYPE and ENTITY declarations are forbidden.",
    ],
    [
      "script",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Mark</title><script>alert(1)</script></svg>',
      "image/svg+xml",
      {},
      "SVG element script is not permitted by the secure profile.",
    ],
    [
      "an imported style sheet",
      '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>Mark</title><style>@import "https://assets.example/style";</style></svg>',
      "image/svg+xml",
      {},
      "SVG element style is not permitted by the secure profile.",
    ],
    [
      "an oversized declared body",
      "<svg/>",
      "image/svg+xml",
      { "content-length": "32769" },
      "Logo exceeds the 32 KiB uncompressed limit.",
    ],
    [
      "a misleading media type",
      "<svg/>",
      "text/html",
      {},
      "Logo content type is not image/svg+xml.",
    ],
  ] as const)(
    "rejects %s before the logo can be used",
    async (_caseName, body, contentType, extraHeaders, expectedIssue) => {
      const finding = await recordPlugin.check.run({
        domain: "example.test",
        resolver: bimiResolver(),
        fetcher: () =>
          Promise.resolve(
            new Response(body, {
              headers: { "content-type": contentType, ...extraHeaders },
            }),
          ),
      });

      expect(finding).toMatchObject({
        status: "fail",
        observed: expectedIssue,
      });
    },
  );

  it.each([
    ["loopback IPv4", { a: ["127.0.0.1"] }],
    ["private RFC 1918 IPv4", { a: ["172.16.0.1"] }],
    ["link-local IPv4", { a: ["169.254.169.254"] }],
    ["CGNAT IPv4", { a: ["100.64.0.1"] }],
    ["loopback IPv6", { aaaa: ["::1"] }],
    ["link-local IPv6", { aaaa: ["fe80::1"] }],
    ["unique-local IPv6", { aaaa: ["fc00::1"] }],
    ["RFC 9637 documentation IPv6", { aaaa: ["3fff::1"] }],
    ["mixed public and private addresses", { a: ["8.8.8.8", "127.0.0.1"] }],
    ["no resolved public addresses", {}],
  ] as const)(
    "refuses to fetch a BIMI logo whose host resolves to %s",
    async (_label, addresses) => {
      const fetcher = vi.fn<typeof fetch>(() =>
        Promise.resolve(new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } })),
      );
      const finding = await recordPlugin.check.run({
        domain: "example.test",
        resolver: bimiResolver("v=BIMI1; l=https://assets.example/logo.svg; a=", addresses),
        fetcher,
      });

      expect(finding.status).toBe("fail");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
});
