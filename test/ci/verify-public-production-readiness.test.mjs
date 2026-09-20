import { describe, expect, it, vi } from "vitest";

import {
  exactPublicTarget,
  validateControlPlane,
  validatePublicHttpsResponse,
  waitForReadiness,
} from "../../scripts/ci/verify-public-production-readiness.mjs";

const domain = {
  hostname: "public.example.invalid",
  service: "production-public",
  zone_id: "zone-id",
  zone_name: "example.invalid",
};
const dnsRecord = {
  content: "100::",
  name: "public.example.invalid",
  proxied: true,
  type: "AAAA",
};
const mailRecord = {
  content: "mail.example.invalid",
  name: "public.example.invalid",
  priority: 10,
  proxied: false,
  type: "MX",
};

describe("public production readiness", () => {
  it("probes the public Worker's deterministic non-mutating TLS report contract", () => {
    expect(
      exactPublicTarget(
        {
          env: {
            public: {
              name: domain.service,
              routes: [
                { custom_domain: true, pattern: domain.hostname },
                { custom_domain: true, pattern: "mta-sts.owner.example.invalid" },
              ],
              vars: { PUBLIC_HOSTED_ASSET_ORIGIN: `https://${domain.hostname}` },
            },
          },
        },
        `https://${domain.hostname}`,
      ),
    ).toEqual({
      hostname: domain.hostname,
      service: domain.service,
      url: `https://${domain.hostname}/v1/tls`,
    });
  });

  it("accepts only the TLS report method contract from the public Worker", () => {
    expect(
      validatePublicHttpsResponse(
        new Response(null, {
          status: 405,
          headers: { allow: "POST", "cache-control": "no-store" },
        }),
      ),
    ).toBe(405);
    expect(() =>
      validatePublicHttpsResponse(
        new Response(null, {
          status: 405,
          headers: { allow: "GET", "cache-control": "no-store" },
        }),
      ),
    ).toThrow("unexpected response contract");
  });

  it("accepts only the exact Worker association and managed originless DNS record", () => {
    expect(
      validateControlPlane({
        dnsRecords: [dnsRecord, mailRecord],
        domainRecords: [domain],
        hostname: domain.hostname,
        service: domain.service,
      }),
    ).toEqual({ zoneId: "zone-id", zoneName: "example.invalid" });

    expect(() =>
      validateControlPlane({
        dnsRecords: [dnsRecord, dnsRecord, mailRecord],
        domainRecords: [domain],
        hostname: domain.hostname,
        service: domain.service,
      }),
    ).toThrow("exactly one");
    expect(() =>
      validateControlPlane({
        dnsRecords: [{ ...dnsRecord, proxied: false }],
        domainRecords: [domain],
        hostname: domain.hostname,
        service: domain.service,
      }),
    ).toThrow("proxied AAAA 100::");
  });

  it("retries DNS and HTTPS together and succeeds only on the exact HTTP 405 contract", async () => {
    let clock = 0;
    const authoritativeProbe = vi
      .fn()
      .mockRejectedValueOnce(new Error("not propagated"))
      .mockResolvedValue(["192.0.2.1"]);
    const publicProbe = vi.fn().mockResolvedValue(["192.0.2.2"]);
    const httpsProbe = vi.fn().mockResolvedValueOnce(503).mockResolvedValue(405);
    const result = await waitForReadiness({
      authoritativeProbe,
      deadlineMs: 20_000,
      delay: async (milliseconds) => {
        clock += milliseconds;
      },
      httpsProbe,
      maxAttempts: 3,
      now: () => clock,
      publicProbe,
      retryDelayMs: 5_000,
    });

    expect(result).toMatchObject({ attempt: 2, https: "status=405" });
    expect(authoritativeProbe).toHaveBeenCalledTimes(2);
    expect(publicProbe).toHaveBeenCalledTimes(2);
    expect(httpsProbe).toHaveBeenCalledTimes(2);
  });

  it("reports the final DNS and HTTP states when the bounded poll expires", async () => {
    let clock = 0;
    await expect(
      waitForReadiness({
        authoritativeProbe: async () => {
          throw new Error("NXDOMAIN");
        },
        deadlineMs: 6_000,
        delay: async (milliseconds) => {
          clock += milliseconds;
        },
        httpsProbe: async () => 525,
        maxAttempts: 2,
        now: () => clock,
        publicProbe: async () => ["192.0.2.2"],
        retryDelayMs: 5_000,
      }),
    ).rejects.toThrow(/NXDOMAIN.*addresses=1.*status=525/u);
  });

  it("does not accept a successful probe batch that completes after the deadline", async () => {
    const now = vi
      .fn()
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValue(6_001);
    await expect(
      waitForReadiness({
        authoritativeProbe: async () => ["192.0.2.1"],
        deadlineMs: 6_000,
        httpsProbe: async () => 200,
        maxAttempts: 1,
        now,
        publicProbe: async () => ["192.0.2.2"],
      }),
    ).rejects.toThrow(/addresses=1.*addresses=1.*status=200/u);
  });
});
