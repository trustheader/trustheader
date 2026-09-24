import { describe, expect, it } from "vitest";

const rejected =
  'Invalid redirect value, must be one of "follow" or "manual" ("error" won\'t be implemented since it does not make sense at the edge; use "manual" and check the response status code).';

describe("outbound redirect request options in workerd", () => {
  it.each([
    ["BIMI certificate", "https://certificate.example.invalid/mark.pem", 10_000],
    ["BIMI media", "https://media.example.invalid/logo.svg", 10_000],
    ["Teams OpenID", "https://metadata.example.invalid/openidconfiguration", 5_000],
    ["Teams keys", "https://keys.example.invalid/keys", 5_000],
  ] as const)("constructs the %s request without network", (_site, url, timeout) => {
    expect(navigator.userAgent).toBe("Cloudflare-Workers");
    const init: RequestInit = {
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    };
    expect(() => new Request(url, { ...init, redirect: "error" })).toThrow(rejected);
    expect(() => new Request(url, init)).not.toThrow();
    expect(() => new Request(url, { redirect: "error" })).toThrow(rejected);
    expect(() => new Request(url, { signal: AbortSignal.timeout(timeout) })).not.toThrow();
  });
});
