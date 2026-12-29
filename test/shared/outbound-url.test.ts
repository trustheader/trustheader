import { describe, expect, it, vi } from "vitest";

import {
  guardedPublicHttpsFetch,
  isAllowedPublicHostname,
  isPublicIpAddress,
  parsePublicHttpsUrl,
  resolvesOnlyToPublicAddresses,
} from "../../src/shared/outbound-url";
import type { DnsResponse, Resolver } from "../../src/shared/resolver";

function dnsAnswerResponse(
  answers: readonly { readonly name: string; readonly type: number; readonly data: string }[],
  status = 0,
): DnsResponse {
  return {
    transport: "json",
    resolver: "primary",
    message: {
      Status: status,
      Answer: answers.map((record) => ({ ...record, TTL: 300 })),
    },
  };
}

function resolverFor(answers: {
  readonly a?: readonly { readonly type: number; readonly data: string }[];
  readonly aaaa?: readonly { readonly type: number; readonly data: string }[];
}): Resolver {
  return {
    query: (name, type) => {
      const records = type === "A" ? (answers.a ?? []) : (answers.aaaa ?? []);
      return Promise.resolve(
        dnsAnswerResponse(records.map((record) => ({ name: `${name}.`, ...record }))),
      );
    },
  };
}

describe("shared outbound public HTTPS destination policy", () => {
  it.each([
    ["standard HTTPS URL", "https://assets.example/logo.svg", "https://assets.example/logo.svg"],
    ["explicit port 443", "https://assets.example:443/mark.pem", "https://assets.example/mark.pem"],
    [
      "at-sign in path segment",
      "https://assets.example/@brand/logo.svg",
      "https://assets.example/@brand/logo.svg",
    ],
  ] as const)("accepts %s", (_label, candidate, expectedHref) => {
    const parsed = parsePublicHttpsUrl(candidate);
    expect(parsed?.href).toBe(expectedHref);
  });

  it.each([
    ["HTTP scheme", "http://assets.example/logo.svg"],
    ["FTP scheme", "ftp://assets.example/logo.svg"],
    ["username and password credentials", "https://user:pass@assets.example/logo.svg"],
    ["username-only credentials", "https://user@assets.example/logo.svg"],
    ["password-only credentials", "https://:pass@assets.example/logo.svg"],
    ["empty userinfo separator", "https://@assets.example/logo.svg"],
    ["empty userinfo with colon", "https://:@assets.example/logo.svg"],
    ["embedded tab character", "https://assets.example\t/logo.svg"],
    ["embedded newline character", "https://assets.example/\nlogo.svg"],
    ["non-443 explicit port", "https://assets.example:8443/logo.svg"],
    ["port 80 on HTTPS", "https://assets.example:80/logo.svg"],
    ["IPv4 loopback literal", "https://127.0.0.1/logo.svg"],
    ["IPv4 link-local literal", "https://169.254.169.254/logo.svg"],
    ["IPv4 RFC 1918 literal", "https://172.16.0.1/logo.svg"],
    ["public IPv4 literal", "https://8.8.8.8/logo.svg"],
    ["integer-encoded IPv4 literal", "https://2130706433/logo.svg"],
    ["hex-encoded IPv4 literal", "https://0x7f.0.0.1/logo.svg"],
    ["IPv6 loopback literal", "https://[::1]/logo.svg"],
    ["IPv6 link-local literal", "https://[fe80::1]/logo.svg"],
    ["IPv4-mapped IPv6 literal", "https://[::ffff:127.0.0.1]/logo.svg"],
    ["public IPv6 literal", "https://[2606:4700:4700::1111]/logo.svg"],
    ["localhost", "https://localhost/logo.svg"],
    ["single-label hostname", "https://intranet/logo.svg"],
    [".localhost suffix", "https://assets.localhost/logo.svg"],
    [".local suffix", "https://assets.local/logo.svg"],
    [".internal suffix", "https://assets.internal/logo.svg"],
    [".home.arpa suffix", "https://assets.home.arpa/logo.svg"],
    [".localdomain suffix", "https://assets.localdomain/logo.svg"],
    ["trailing dot hostname", "https://assets.example./logo.svg"],
  ] as const)("rejects %s", (_label, candidate) => {
    expect(parsePublicHttpsUrl(candidate)).toBeNull();
  });

  it("rejects non-public hostnames in isAllowedPublicHostname", () => {
    expect(isAllowedPublicHostname("assets.example")).toBe(true);
    expect(isAllowedPublicHostname("localhost")).toBe(false);
    expect(isAllowedPublicHostname("intranet")).toBe(false);
    expect(isAllowedPublicHostname("127.0.0.1")).toBe(false);
    expect(isAllowedPublicHostname("[::1]")).toBe(false);
    expect(isAllowedPublicHostname("assets.internal")).toBe(false);
  });

  it.each([
    ["public IPv4", "8.8.8.8", true],
    ["public IPv6", "2606:4700:4700::1111", true],
    ["loopback IPv4", "127.0.0.1", false],
    ["RFC 1918 IPv4", "192.168.1.10", false],
    ["link-local IPv4", "169.254.169.254", false],
    ["loopback IPv6", "::1", false],
    ["IPv4-mapped IPv6", "::ffff:8.8.8.8", false],
    ["special-purpose IPv6", "2001:10::1", false],
    ["special-purpose IPv6", "2001:20::1", false],
    ["RFC 3849 IPv6 documentation", "2001:db8::1", false],
    ["RFC 9637 IPv6 documentation", "3fff::1", false],
    ["RFC 9637 IPv6 documentation upper boundary", "3fff:0fff::1", false],
    ["global IPv6 above RFC 9637 range", "3fff:1000::1", true],
  ] as const)("classifies %s (%s) public=%s", (_label, ip, expected) => {
    expect(isPublicIpAddress(ip)).toBe(expected);
  });

  it.each([
    [
      "a single-label CNAME target",
      [
        { type: 5, data: "intranet." },
        { type: 1, data: "8.8.8.8" },
      ],
    ],
    [
      "an IPv4 literal CNAME target",
      [
        { type: 5, data: "127.0.0.1." },
        { type: 1, data: "8.8.8.8" },
      ],
    ],
    [
      "an internal-suffix CNAME target",
      [
        { type: 5, data: "service.internal." },
        { type: 1, data: "8.8.8.8" },
      ],
    ],
  ] as const)("rejects DNS answers containing %s", async (_label, aRecords) => {
    const allowed = await resolvesOnlyToPublicAddresses(
      "assets.example",
      resolverFor({ a: aRecords }),
    );
    expect(allowed).toBe(false);
  });

  it("allows DNS answers with a public CNAME target and public address", async () => {
    const allowed = await resolvesOnlyToPublicAddresses(
      "assets.example",
      resolverFor({
        a: [
          { type: 5, data: "cdn.assets.example." },
          { type: 1, data: "8.8.8.8" },
        ],
      }),
    );
    expect(allowed).toBe(true);
  });

  it("refuses disallowed destinations before calling fetcher", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const result = await guardedPublicHttpsFetch("https://@assets.example/logo.svg", {
      fetcher,
    });
    expect(result).toEqual({ ok: false, reason: "disallowed-destination" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
