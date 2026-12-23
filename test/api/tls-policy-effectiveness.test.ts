import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/tls-policy-effectiveness";
import type { TlsPolicyEffectivenessRepository } from "../../src/features/tls/policy-effectiveness";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

function request(path: string, method = "GET"): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

function dependencies(repository: TlsPolicyEffectivenessRepository) {
  return {
    accessEnvironment,
    accessVerification: { verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })) },
    tenantId: "tenant-a",
    reports: {
      listReports: vi.fn(() => Promise.resolve([])),
      findReport: vi.fn(() => Promise.resolve(null)),
    },
    tlsPolicyEffectiveness: repository,
  } as ApiHandlerDependencies & {
    tlsPolicyEffectiveness: TlsPolicyEffectivenessRepository;
  };
}

describe("TLS policy effectiveness API module", () => {
  it("authenticates and returns one tenant-scoped domain projection", async () => {
    const get = vi.fn(() =>
      Promise.resolve({
        policyDomain: "example.invalid",
        evidenceAvailability: "no-reports" as const,
        servedPolicies: [],
        periods: [],
        failures: [],
        failureSummary: {
          policyAttributable: 0,
          deliveryPath: 0,
          unrelatedPolicy: 0,
          unknown: 0,
        },
        testingToEnforce: {
          state: "cannot-evaluate" as const,
          policyId: null,
          reasons: ["No TLS-RPT submissions were observed."],
        },
      }),
    );
    const response = await handle(
      request("/api/v1/tls-policy-effectiveness?policyDomain=Example.Invalid"),
      dependencies({ get }),
    );

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: { policyDomain: "example.invalid", evidenceAvailability: "no-reports" },
    });
    expect(get).toHaveBeenCalledWith("tenant-a", "example.invalid");
  });

  it("rejects duplicate domains, extra query keys, and unsupported methods", async () => {
    const get = vi.fn();
    const context = dependencies({ get });
    const requests = [
      request("/api/v1/tls-policy-effectiveness?policyDomain=one.invalid&policyDomain=two.invalid"),
      request("/api/v1/tls-policy-effectiveness?policyDomain=example.invalid&extra=1"),
    ];
    for (const invalid of requests) {
      expect((await handle(invalid, context))?.status).toBe(400);
    }
    expect(
      (
        await handle(
          request("/api/v1/tls-policy-effectiveness?policyDomain=example.invalid", "POST"),
          context,
        )
      )?.status,
    ).toBe(405);
    expect(get).not.toHaveBeenCalled();
  });

  it("does not handle another route", async () => {
    const response = await handle(
      request("/api/v1/tls-policy-effectiveness-extra?policyDomain=example.invalid"),
      dependencies({ get: vi.fn() }),
    );
    expect(response).toBeNull();
  });
});
