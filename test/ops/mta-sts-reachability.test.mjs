import { describe, expect, it } from "vitest";

import {
  CLIENT_SIGNATURES,
  checkMtaStsReachability,
  parseHostnameArguments,
} from "../../scripts/mta-sts-reachability.mjs";

const HOSTNAME = "mta-sts.example.invalid";

describe("MTA-STS anonymous-client reachability", () => {
  it("accepts exactly one hostname", () => {
    expect(parseHostnameArguments([HOSTNAME])).toBe(HOSTNAME);
    expect(() => parseHostnameArguments([])).toThrow("exactly one hostname");
    expect(() => parseHostnameArguments([HOSTNAME, "other.example.invalid"])).toThrow(
      "exactly one hostname",
    );
    expect(() => parseHostnameArguments([`https://${HOSTNAME}`])).toThrow("hostname");
  });

  it("accepts the expected Worker policy and TLS endpoint responses for every signature", async () => {
    const seen = [];
    const report = await checkMtaStsReachability(HOSTNAME, {
      request: async (url, options) => {
        seen.push({ url, options });
        return {
          status: new URL(url).pathname === "/.well-known/mta-sts.txt" ? 200 : 405,
          headers:
            new URL(url).pathname === "/.well-known/mta-sts.txt"
              ? { "content-type": "text/plain;charset=utf-8", "cache-control": "no-store" }
              : { allow: "POST", "cache-control": "no-store" },
          bodyPrefix:
            new URL(url).pathname === "/.well-known/mta-sts.txt"
              ? "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n"
              : "",
        };
      },
    });

    expect(report.ok).toBe(true);
    expect(report.results).toHaveLength(CLIENT_SIGNATURES.length * 2);
    expect(report.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "/.well-known/mta-sts.txt",
          status: 200,
          classification: "worker-response",
        }),
        expect.objectContaining({
          path: "/v1/tls",
          status: 405,
          classification: "worker-response",
        }),
      ]),
    );
    expect(
      seen.filter(({ options }) => !Object.hasOwn(options.headers, "user-agent")),
    ).toHaveLength(2);
  });

  it("fails and identifies the known Cloudflare error 1010 edge response", async () => {
    const report = await checkMtaStsReachability(HOSTNAME, {
      request: async () => ({
        status: 403,
        headers: { "content-type": "text/html" },
        bodyPrefix: "<title>Error 1010</title>",
      }),
    });

    expect(report.ok).toBe(false);
    expect(report.results).toHaveLength(CLIENT_SIGNATURES.length * 2);
    expect(report.results.every(({ classification }) => classification === "edge-rejection")).toBe(
      true,
    );
    expect(report.results.every(({ evidence }) => evidence === "cloudflare-error-1010")).toBe(true);
  });

  it("fails an unexpected response without claiming it reached the Worker", async () => {
    const report = await checkMtaStsReachability(HOSTNAME, {
      request: async () => ({ status: 503, headers: {}, bodyPrefix: "application error" }),
    });

    expect(report.ok).toBe(false);
    expect(report.results[0]).toMatchObject({
      status: 503,
      classification: "unexpected-response",
      evidence: "unexpected-status",
    });
  });

  it("does not accept an expected status without the Worker body and headers", async () => {
    const report = await checkMtaStsReachability(HOSTNAME, {
      request: async (url) => ({
        status: new URL(url).pathname === "/.well-known/mta-sts.txt" ? 200 : 405,
        headers: {},
        bodyPrefix: "generic edge response",
      }),
    });

    expect(report.ok).toBe(false);
    expect(
      report.results.every(({ classification }) => classification === "unexpected-response"),
    ).toBe(true);
  });

  it("fails stalled requests at the absolute per-request deadline", async () => {
    const report = await checkMtaStsReachability(HOSTNAME, {
      request: (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      timeoutMs: 1,
    });

    expect(report.ok).toBe(false);
    expect(report.results).toHaveLength(CLIENT_SIGNATURES.length * 2);
    expect(report.results.every(({ classification }) => classification === "request-error")).toBe(
      true,
    );
  });
});
